// review.format: the Markdown template a posted review is written in (plan: Peer review,
// "Your comment format"). Two sections, `## Comment` for one inline comment and `## Summary`
// for the review's body, each with {{placeholders}}. A review that doesn't parse against it
// is refused, and `factory validate` says so for .factory/review-format.md.

export const DEFAULT_FORMAT = `## Comment

**{{severity}}**: {{text}}
{{evidence}}

## Summary

**Verdict: {{verdict}}**

{{main}}

{{findings}}
`;

const SLOTS = {
  comment: ["severity", "text", "evidence", "file", "line"],
  summary: ["verdict", "main", "findings", "count"],
} as const;
type Part = keyof typeof SLOTS;

export type Format = { comment: string; summary: string };

// The two sections and what is wrong with them; no errors means the template is usable.
export function parseFormat(text: string): { format?: Format; errors: string[] } {
  const parts: Partial<Record<Part, string>> = {};
  const errors: string[] = [];
  const marks = [...text.matchAll(/^##\s+(comment|summary)\s*$/gim)];
  marks.forEach((m, i) => {
    const part = m[1].toLowerCase() as Part;
    if (parts[part] != null) errors.push(`format: two "## ${m[1]}" sections`);
    parts[part] = text.slice(m.index! + m[0].length, marks[i + 1]?.index ?? text.length).trim();
  });
  for (const part of ["comment", "summary"] as Part[]) {
    if (!parts[part]) { errors.push(`format: needs a "## ${part[0].toUpperCase() + part.slice(1)}" section with text under it`); continue; }
    for (const [, name] of parts[part]!.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) {
      if (!(SLOTS[part] as readonly string[]).includes(name)) errors.push(`format: {{${name}}} is not a ${part} placeholder (${SLOTS[part].join(", ")})`);
    }
  }
  if (parts.summary && !/\{\{\s*verdict\s*\}\}/.test(parts.summary)) errors.push("format: the summary needs {{verdict}}, which goes at the top of the review");
  if (parts.comment && !/\{\{\s*text\s*\}\}/.test(parts.comment)) errors.push("format: the comment needs {{text}}");
  return errors.length ? { errors } : { format: { comment: parts.comment!, summary: parts.summary! }, errors };
}

export const formatErrors = (text: string) => parseFormat(text).errors;

export const fill = (tpl: string, vars: Record<string, string | number | null | undefined>) =>
  tpl.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => String(vars[k] ?? "")).replace(/\n{3,}/g, "\n\n").trim();
