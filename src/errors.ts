export interface ToolErrorResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError: true;
}

export class PrismMcpError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "PrismMcpError";
    this.code = code;
    this.hint = hint;
  }

  toToolError(): ToolErrorResult {
    const text = this.hint ? `[${this.code}] ${this.message} ${this.hint}` : `[${this.code}] ${this.message}`;
    return {
      content: [{ type: "text", text }],
      isError: true,
    };
  }
}

export function formatToolError(err: unknown): ToolErrorResult {
  if (err instanceof PrismMcpError) {
    return err.toToolError();
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: `[INTERNAL_ERROR] ${msg}` }],
    isError: true,
  };
}
