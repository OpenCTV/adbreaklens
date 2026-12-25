// The command that the page offers for an address.

const REPO = 'OpenCTV/adbreaklens';

// Safe between double quotes in sh, zsh, PowerShell and the Windows prompt.
const shellQuote = (s) => `"${s.replace(/["'$`\\!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}"`;

/**
 * Three things on Windows change an address even between quotes. The Command
 * Prompt fills in %NAME%, %NAME:~0,5% and %NAME:a=b%. npx before npm 10.9,
 * started from PowerShell, runs what follows an & as a command of its own. And
 * PowerShell takes curly quotes for real ones, so only plain ASCII is left as is.
 */
const unsafeOnWindows = (url) => /[&|<>^]|[^\x20-\x7e]|%(?![0-9a-f]{2}%)[a-z_][\w()]*(:[^%]*)?%|%cd(:[^%]*)?%/i.test(url);

/** Every character that a shell could act on becomes %XX. The command turns it back. */
const encodeAll = (url) => encodeURIComponent(url.replace(/\p{Cs}/gu, '\ufffd').replace(/[^\x21-\x7e]+/g, encodeURIComponent))
  .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export const command = (url) => `npx github:${REPO} ${!url ? 'manifest.mpd' : unsafeOnWindows(url) ? encodeAll(url) : shellQuote(url)}`;
