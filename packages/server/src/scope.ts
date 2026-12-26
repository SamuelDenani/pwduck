/**
 * The scope is the last segment of `/sync/<scope>`. The rule keeps it safe as a file name and as
 * a Durable Object name.
 */
export const scopeFromPath = (pathname: string) =>
  /^\/sync\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)?.[1];
