/**
 * Skill review — the deterministic half of "is this playbook any good?".
 *
 * The `skill_review` tool hands the model the text of a skill plus these findings; the
 * judgement (is this the right playbook, what is missing, is the order right?) stays with the
 * model. The checks here are the ones a reviewer should never have to remember: the
 * description is the only thing a session sees before loading, tool names rot the moment an
 * MCP server is uninstalled, and a package that promises files it does not ship fails at the
 * worst possible moment.
 */

export type SkillFindingSeverity = 'error' | 'warn' | 'hint';

export interface SkillFinding {
  severity: SkillFindingSeverity;
  /** Stable code, so a test and the agent can talk about one check. */
  code: string;
  message: string;
}

export interface SkillReviewInput {
  name: string;
  description: string;
  /** Markdown instructions, front matter already stripped. */
  body: string;
  /** Files the package promised but does not ship (`SkillInfo.missing`). */
  missing?: string[];
  /** Tool names the catalogue offers right now; absent skips the reference check. */
  knownTools?: string[];
}

/** A skill name is a folder name on disk, so it is a slug. */
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
/** A step line: "1. ...", "- ...", "* ...". */
const STEP_RE = /^\s*(?:\d+[.)]|[-*])\s+\S/;
/** A backticked snake_case token is a tool or a plugin id, never prose. */
const TOOL_REF_RE = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g;

const MIN_DESCRIPTION = 24;
const MAX_DESCRIPTION = 300;
const THIN_BODY = 120;
const LONG_BODY = 6_000;

/** Words that carry no meaning on their own when comparing a name with its description. */
const STOP_WORDS = new Set(['a', 'an', 'and', 'for', 'of', 'skill', 'the', 'to', 'with']);

export function reviewSkill(input: SkillReviewInput): SkillFinding[] {
  const findings: SkillFinding[] = [];
  const name = input.name.trim();
  const description = input.description.trim();
  const body = input.body.trim();

  if (!NAME_RE.test(name)) {
    findings.push({
      severity: 'error',
      code: 'name',
      message: `"${name || '(empty)'}" is not a skill name — lowercase letters, digits and hyphens only, because the name becomes a folder on disk.`,
    });
  }

  if (!description) {
    findings.push({
      severity: 'error',
      code: 'description-empty',
      message:
        'no description — it is the only line a session sees before deciding whether to load the skill.',
    });
  } else if (description.length < MIN_DESCRIPTION) {
    findings.push({
      severity: 'warn',
      code: 'description-thin',
      message: `the description is ${description.length} characters — say what the skill does AND when to reach for it.`,
    });
  } else if (description.length > MAX_DESCRIPTION) {
    findings.push({
      severity: 'warn',
      code: 'description-long',
      message: `the description is ${description.length} characters — every session carries it in its prompt, so keep it to one sentence.`,
    });
  }

  if (description && restatesName(description, name)) {
    findings.push({
      severity: 'warn',
      code: 'description-repeats-name',
      message:
        'the description only restates the name — it should say when the skill applies, not what it is called.',
    });
  }

  if (!body) {
    findings.push({
      severity: 'error',
      code: 'body-empty',
      message: 'no instructions — a skill is the playbook the model follows once it loads it.',
    });
  } else {
    if (body.length < THIN_BODY) {
      findings.push({
        severity: 'warn',
        code: 'body-thin',
        message: `the playbook is ${body.length} characters — too thin to be worth loading; spell out the steps.`,
      });
    }
    if (body.length > LONG_BODY) {
      findings.push({
        severity: 'warn',
        code: 'body-long',
        message: `the playbook is ${body.length} characters — it costs a large part of the context window; keep the steps and move the reference material into bundled files.`,
      });
    }
    if (!body.split('\n').some((line) => STEP_RE.test(line))) {
      findings.push({
        severity: 'hint',
        code: 'body-no-steps',
        message:
          'no numbered or bulleted steps — a playbook reads best as the ordered moves that make the flow work.',
      });
    }
  }

  for (const file of input.missing ?? []) {
    findings.push({
      severity: 'error',
      code: 'missing-file',
      message: `the package points at "${file}" but does not ship it — the skill is incomplete until it is installed.`,
    });
  }

  if (input.knownTools) {
    const known = new Set(input.knownTools);
    const reported = new Set<string>();
    for (const match of body.matchAll(TOOL_REF_RE)) {
      const ref = match[1] as string;
      if (known.has(ref) || reported.has(ref)) continue;
      reported.add(ref);
      findings.push({
        severity: 'warn',
        code: 'unknown-tool',
        message: `the playbook calls \`${ref}\`, which this catalogue does not offer — the model will fail on it unless the server or plugin behind it is installed and enabled here.`,
      });
    }
  }

  return findings;
}

/** True when the description adds nothing beyond the words already in the name. */
function restatesName(description: string, name: string): boolean {
  const words = (text: string) =>
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
  const named = new Set(words(name));
  const said = words(description);
  return said.length > 0 && said.every((word) => named.has(word));
}
