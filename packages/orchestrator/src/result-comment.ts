// Reads one comment and tells whether it ends a step, and how.

export interface ExpectedResult {
  step: string;
  results: readonly string[];
  author: { kind: "agent"; title: string; icon: string } | { kind: "person" };
}

export type ResultComment =
  | { kind: "none" }
  | { kind: "result"; name: string; jobCode?: string }
  | { kind: "invalid"; problems: string[] };

const JOB_LINE = /^<!-- centaur-job: (\S+) -->$/;

export function readResultComment(body: string, expected: ExpectedResult): ResultComment {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.replace(/^ +| +$/g, ""))
    .filter((l) => l !== "");
  const agent = expected.author.kind === "agent";
  const problems: string[] = [];

  let resultIndex = 0;
  if (expected.author.kind === "agent") {
    const header = `${expected.author.icon} ${expected.author.title} · ${expected.step}`;
    const first = lines[0];
    if (first === header) {
      resultIndex = 1;
    } else if (first !== undefined && first.startsWith("/")) {
      // The header is missing: the first line is the result line.
      problems.push(`The first line must be the header "${header}".`);
    } else {
      resultIndex = 1;
      if (first !== undefined) problems.push(`The first line must be the header "${header}", but is "${first}".`);
    }
  }

  const resultLine = lines[resultIndex];
  if (resultLine === undefined || !resultLine.startsWith("/")) return { kind: "none" };

  const name = resultLine.slice(1);
  const allowed = agent ? [...expected.results, "need_input"] : expected.results;
  if (!allowed.includes(name)) {
    problems.push(
      `The result "${resultLine}" is not one of: ${allowed.map((r) => `/${r}`).join(", ")}.`,
    );
  }

  let jobCode: string | undefined;
  if (agent) {
    const last = lines[lines.length - 1]!;
    const m = lines.length - 1 > resultIndex ? JOB_LINE.exec(last) : null;
    if (m) jobCode = m[1];
    else problems.push("The last line must be exactly `<!-- centaur-job: <code> -->`.");
  }

  if (problems.length > 0) return { kind: "invalid", problems };
  return jobCode === undefined ? { kind: "result", name } : { kind: "result", name, jobCode };
}
