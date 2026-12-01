// Codex reports every command it runs wrapped in a login shell, for example
//   /bin/zsh -lc 'npm test'      or      /bin/bash -c "echo \"a b\""
// so an exact comparison with a configured verification command never matched. This undoes
// exactly one such wrapper: a known shell (by basename), the flag -c or -lc (also -l -c), and a
// single script word, quoted by POSIX shell rules. Anything else (more words, unquoted shell
// operators, an unknown shell or flag, unbalanced quotes) is not a plain wrapper and is left as
// is, so matching stays exact rather than becoming a substring or fuzzy match.

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh"]);
// Unquoted characters that make the wrapper line more than "shell flag script".
const OPERATORS = new Set([";", "&", "|", "<", ">", "(", ")", "`", "\n"]);
// Inside double quotes a backslash escapes only these characters (POSIX).
const DOUBLE_QUOTE_ESCAPES = new Set(["$", "`", "\"", "\\", "\n"]);

// POSIX-style split into words, honouring single quotes, double quotes and backslashes.
// Returns null for unbalanced quotes, unquoted operators, or an unquoted $ (expansion).
export function shellWords(line) {
  const words = [];
  let word = null;
  let index = 0;
  const text = String(line);
  while (index < text.length) {
    const char = text[index];
    if (char === " " || char === "\t") {
      if (word !== null) { words.push(word); word = null; }
      index += 1;
      continue;
    }
    if (OPERATORS.has(char) || char === "$") return null;
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return null;
      word = (word ?? "") + text.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (char === "\"") {
      let value = "";
      index += 1;
      for (;;) {
        if (index >= text.length) return null;
        const inner = text[index];
        if (inner === "\"") { index += 1; break; }
        if (inner === "\\" && index + 1 < text.length && DOUBLE_QUOTE_ESCAPES.has(text[index + 1])) {
          // Backslash-newline is a line continuation and disappears.
          if (text[index + 1] !== "\n") value += text[index + 1];
          index += 2;
          continue;
        }
        if (inner === "$" || inner === "`") return null;
        value += inner;
        index += 1;
      }
      word = (word ?? "") + value;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= text.length) return null;
      if (text[index + 1] !== "\n") word = (word ?? "") + text[index + 1];
      index += 2;
      continue;
    }
    word = (word ?? "") + char;
    index += 1;
  }
  if (word !== null) words.push(word);
  return words;
}

// The script inside a `<shell> -c|-lc <script>` wrapper, or null when the line is not one.
export function unwrapShellCommand(command) {
  const words = shellWords(String(command ?? "").trim());
  if (!words || words.length < 3) return null;
  const shell = words[0].split("/").pop();
  if (!SHELLS.has(shell)) return null;
  const flags = words.slice(1, -1).join(" ");
  if (!["-c", "-lc", "-l -c"].includes(flags)) return null;
  return words.at(-1);
}

// The form compared for verification matching: the unwrapped script (trimmed) when the command
// is a plain shell wrapper, otherwise the trimmed command itself.
export function normalizeReportedCommand(command) {
  const unwrapped = unwrapShellCommand(command);
  return (unwrapped ?? String(command ?? "")).trim();
}

// Map from normalized form to the configured command, for exact lookups of reported commands.
export function verificationCommandIndex(commands = []) {
  const index = new Map();
  for (const command of commands) {
    const configured = String(command).trim();
    if (!configured) continue;
    const key = normalizeReportedCommand(configured);
    if (!index.has(key)) index.set(key, configured);
  }
  return index;
}
