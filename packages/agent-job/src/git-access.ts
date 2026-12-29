// GitHub access without ever holding the token: git and gh read the token file each time they run.

export const TOKEN_FILE = "/var/run/centaur/git-token";
export const GH_PATH = "/usr/local/bin/gh";

export function gitConfigEnv(opts: {
  tokenFile?: string;
  name?: string | undefined;
  email?: string | undefined;
}): Record<string, string> {
  const tokenFile = opts.tokenFile ?? TOKEN_FILE;
  const entries: [string, string][] = [
    [
      "credential.https://github.com.helper",
      `!f() { test "$1" = get && echo username=x-access-token && echo "password=$(cat ${tokenFile})"; }; f`,
    ],
  ];
  if (opts.name !== undefined) entries.push(["user.name", opts.name]);
  if (opts.email !== undefined) entries.push(["user.email", opts.email]);
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = key;
    out[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return out;
}

/** A shell script that sets GH_TOKEN from the token file for one gh call only. */
export function ghWrapperText(opts: { tokenFile?: string; ghPath?: string } = {}): string {
  const tokenFile = opts.tokenFile ?? TOKEN_FILE;
  const ghPath = opts.ghPath ?? GH_PATH;
  return `#!/bin/sh
GH_TOKEN="$(cat '${tokenFile}')" || exit 1
export GH_TOKEN
exec '${ghPath}' "$@"
`;
}
