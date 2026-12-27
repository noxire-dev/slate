const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
export const OS: "mac" | "windows" | "linux" = /Mac/.test(agent) ? "mac" : /Windows/.test(agent) || !agent ? "windows" : "linux";

/** The key shortcuts hang off: Command on a Mac, Control everywhere else. */
export const mod = (e: KeyboardEvent | MouseEvent) => (OS === "mac" ? e.metaKey : e.ctrlKey);

/** Shortcuts are written "Ctrl Shift P" or "Ctrl+Shift+P" in the source, and shown as this machine's keyboard has them. */
export function keyLabel(text: string, os = OS): string {
  if (os !== "mac") return text;
  // Tab switching keeps the real Control key: Command+Tab belongs to macOS.
  return text
    .replace(/Ctrl(?=[ +](Shift[ +])?Tab)/g, "⌃")
    .replace(/Ctrl/g, "⌘")
    .replace(/Shift/g, "⇧")
    .replace(/Alt/g, "⌥")
    .replace(/([⌃⌘⇧⌥])[ +](?=\S)/g, "$1");
}

/** What the writing font falls back to when none is chosen. */
export const defaultMono = { mac: "SF Mono", windows: "Cascadia Mono", linux: "the system's monospace" }[OS];
