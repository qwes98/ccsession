/**
 * Skill reconstruction.
 *
 * Three transcript signals name a skill: a `Skill` tool call, a slash-command prompt, and the
 * `attributionSkill` field carried by an assistant message. The first two are statements the
 * transcript makes about an invocation, so they are reported as `explicit`. Attribution says
 * only which skill was active while a message was produced, so it is reported as `inferred`.
 */
import type { NormalizedEvent, ToolOperation } from '../domain/events.js';
import { isAssistantMessage, isUserPrompt } from '../domain/events.js';
import type { SkillUsage } from '../domain/session.js';

const SKILL_TOOL_EVIDENCE = 'Skill tool call';
const SLASH_COMMAND_EVIDENCE = 'slash command invocation';
const ATTRIBUTION_EVIDENCE = 'assistant message skill attribution';

export function buildSkillUsage(
  events: NormalizedEvent[],
  operations: ToolOperation[],
): SkillUsage[] {
  const candidates = [
    ...fromSkillCalls(operations),
    ...fromSlashCommands(events),
    ...fromAttribution(events),
  ];

  const byName = new Map<string, SkillUsage>();
  for (const candidate of candidates) {
    const existing = byName.get(candidate.name);
    if (existing === undefined || supersedes(candidate, existing)) {
      byName.set(candidate.name, candidate);
    }
  }

  return [...byName.values()].sort(bySequenceThenName);
}

function fromSkillCalls(operations: ToolOperation[]): SkillUsage[] {
  const usages: SkillUsage[] = [];
  for (const { call } of operations) {
    if (call.category !== 'skill') continue;
    const name = skillName(call.skillName);
    if (name === undefined) continue;
    usages.push({
      name,
      sequence: call.sequence,
      detection: 'explicit',
      evidence: SKILL_TOOL_EVIDENCE,
      source: call.source,
    });
  }
  return usages;
}

function fromSlashCommands(events: NormalizedEvent[]): SkillUsage[] {
  const usages: SkillUsage[] = [];
  for (const event of events) {
    if (!isUserPrompt(event) || event.detection !== 'slash_command') continue;
    const name = skillName(event.commandName);
    if (name === undefined) continue;
    usages.push({
      name,
      sequence: event.sequence,
      detection: 'explicit',
      evidence: SLASH_COMMAND_EVIDENCE,
      source: event.source,
    });
  }
  return usages;
}

function fromAttribution(events: NormalizedEvent[]): SkillUsage[] {
  const usages: SkillUsage[] = [];
  for (const event of events) {
    if (!isAssistantMessage(event)) continue;
    const name = skillName(event.attributionSkill);
    if (name === undefined) continue;
    usages.push({
      name,
      sequence: event.sequence,
      detection: 'inferred',
      evidence: ATTRIBUTION_EVIDENCE,
      source: event.source,
    });
  }
  return usages;
}

/**
 * Normalize a skill name to the form it is invoked by.
 *
 * Only the leading `/` of a slash command is dropped. A `plugin:` qualifier is part of the
 * name Claude Code resolves, so it is left in place.
 */
function skillName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const name = raw.trim().replace(/^\/+/, '').trim();
  return name.length > 0 ? name : undefined;
}

/**
 * An explicit invocation outranks an attribution regardless of order, because attribution can
 * name a skill that was already active before the transcript shows it being invoked. Within one
 * detection kind the earliest occurrence wins.
 */
function supersedes(candidate: SkillUsage, existing: SkillUsage): boolean {
  if (candidate.detection !== existing.detection) return candidate.detection === 'explicit';
  return candidate.sequence < existing.sequence;
}

function bySequenceThenName(a: SkillUsage, b: SkillUsage): number {
  if (a.sequence !== b.sequence) return a.sequence - b.sequence;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
