export type IniLine =
  | { kind: "blank"; raw: string }
  | { kind: "comment"; raw: string }
  | { kind: "section"; raw: string; section: string }
  | {
      kind: "entry";
      raw: string;
      section: string;
      key: string;
      rawValue: string;
      value: string;
      dirty: boolean;
    };

export interface IniDocument {
  eol: "\r\n" | "\n";
  lines: IniLine[];
}

function unescapeIniChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === "n") {
        out += "\n";
        i++;
      } else if (next === "t") {
        out += "\t";
        i++;
      } else if (next === "r") {
        out += "\r";
        i++;
      } else if (next === "\\") {
        out += "\\";
        i++;
      } else if (next === '"') {
        out += '"';
        i++;
      } else if (next === "#") {
        out += "#";
        i++;
      } else if (next === ";") {
        out += ";";
        i++;
      } else if (next === "x" && i + 5 < input.length) {
        // Qt QSettings sometimes emits \x0000 style escapes
        const hex = input.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 5;
          continue;
        }
        out += ch;
      } else {
        out += next;
        i++;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

export function decodeIniValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  // Preserve Qt typed tokens (@ByteArray, @Variant, @Size, @Rect, @Point, @Invalid) verbatim
  if (/^@(?:ByteArray|Variant|Size|Rect|Point|Invalid)\(/.test(trimmed)) {
    return trimmed;
  }

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeIniChars(trimmed.slice(1, -1));
  }

  return unescapeIniChars(trimmed);
}

export function encodeIniValue(value: string): string {
  // Preserve Qt typed tokens verbatim if passed back directly
  if (/^@(?:ByteArray|Variant|Size|Rect|Point|Invalid)\(/.test(value)) {
    return value;
  }

  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");

  const needsQuotes =
    escaped.includes(";") ||
    escaped.includes("=") ||
    escaped.includes(",") ||
    escaped.includes('"') ||
    /^\s|\s$/.test(escaped);

  if (needsQuotes) {
    return `"${escaped.replace(/"/g, '\\"')}"`;
  }
  return escaped;
}

function findUnquotedCommentIndex(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === ";") {
      return i;
    }
  }
  return -1;
}

function findEqualsIndex(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === "=") {
      return i;
    }
  }
  return -1;
}

export function parseIni(content: string): IniDocument {
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = content.split(/\r?\n/);
  // Drop trailing empty line from final newline so serialize doesn't keep adding lines
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let currentSection = "";
  const lines: IniLine[] = [];

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      lines.push({ kind: "blank", raw });
      continue;
    }
    // QSettings::IniFormat treats only ';' as a comment delimiter, not '#'
    if (trimmed.startsWith(";")) {
      lines.push({ kind: "comment", raw });
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const section = trimmed.slice(1, -1);
      currentSection = section;
      lines.push({ kind: "section", raw, section });
      continue;
    }

    const eqIdx = findEqualsIndex(raw);
    if (eqIdx === -1) {
      lines.push({ kind: "comment", raw });
      continue;
    }

    const key = raw.slice(0, eqIdx).trim();
    let rawValue = raw.slice(eqIdx + 1);
    const commentIdx = findUnquotedCommentIndex(rawValue);
    if (commentIdx !== -1 && !/^@(?:ByteArray|Variant|Size|Rect|Point|Invalid)\(/.test(rawValue.trim())) {
      rawValue = rawValue.slice(0, commentIdx);
    }

    const decoded = decodeIniValue(rawValue);
    lines.push({
      kind: "entry",
      raw,
      section: currentSection,
      key,
      rawValue: rawValue.trim(),
      value: decoded,
      dirty: false,
    });
  }

  return { eol, lines };
}

function sectionMatches(entrySection: string, targetSection: string): boolean {
  if (targetSection === "" || targetSection === "General") {
    return entrySection === "" || entrySection === "General";
  }
  return entrySection === targetSection;
}

export function getIniValue(doc: IniDocument, key: string, section = "General"): string | undefined {
  for (const line of doc.lines) {
    if (line.kind === "entry" && sectionMatches(line.section, section) && line.key === key) {
      return line.value;
    }
  }
  return undefined;
}

export function getIniMap(doc: IniDocument, section = "General"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of doc.lines) {
    if (line.kind === "entry" && sectionMatches(line.section, section)) {
      out[line.key] = line.value;
    }
  }
  return out;
}

export function setIniValue(doc: IniDocument, key: string, value: string, section = "General"): void {
  for (const line of doc.lines) {
    if (line.kind === "entry" && sectionMatches(line.section, section) && line.key === key) {
      if (line.value !== value) {
        line.value = value;
        line.rawValue = encodeIniValue(value);
        line.dirty = true;
      }
      return;
    }
  }

  // Insert into target section if present, else append section or entry cleanly
  const newEntry: IniLine = {
    kind: "entry",
    raw: "",
    section,
    key,
    rawValue: encodeIniValue(value),
    value,
    dirty: true,
  };

  let lastSectionLineIdx = -1;
  let hasTargetSection = false;
  for (let i = 0; i < doc.lines.length; i++) {
    const l = doc.lines[i];
    if (l.kind === "section" && sectionMatches(l.section, section)) {
      hasTargetSection = true;
      lastSectionLineIdx = i;
    } else if (hasTargetSection && l.kind === "section") {
      break;
    } else if (hasTargetSection && l.kind !== "blank") {
      lastSectionLineIdx = i;
    }
  }

  if (hasTargetSection && lastSectionLineIdx !== -1) {
    doc.lines.splice(lastSectionLineIdx + 1, 0, newEntry);
    return;
  }

  if (section !== "" && doc.lines.some((l) => l.kind === "section")) {
    doc.lines.push({ kind: "section", raw: `[${section}]`, section });
  }
  doc.lines.push(newEntry);
}

export function removeIniKeys(doc: IniDocument, keys: ReadonlySet<string>): string[] {
  const lowerKeys = new Set(Array.from(keys, (k) => k.toLowerCase()));
  const removed: string[] = [];
  doc.lines = doc.lines.filter((line) => {
    if (line.kind === "entry" && lowerKeys.has(line.key.toLowerCase())) {
      removed.push(line.key);
      return false;
    }
    return true;
  });
  return removed;
}

export function serializeIni(doc: IniDocument, ensureConfigVersion = false): string {
  if (ensureConfigVersion && getIniValue(doc, "ConfigVersion") === undefined) {
    setIniValue(doc, "ConfigVersion", "1.3");
  }

  const outLines = doc.lines.map((line) => {
    if (line.kind === "entry") {
      if (!line.dirty && line.raw !== "") {
        return line.raw;
      }
      return `${line.key}=${line.rawValue}`;
    }
    return line.raw;
  });

  return outLines.length > 0 ? outLines.join(doc.eol) + doc.eol : "";
}
