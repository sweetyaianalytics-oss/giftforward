import fs from "fs";
import path from "path";

let cachedDotEnv: Record<string, string> | null = null;

function readFallbackEnv(): Record<string, string> {
  if (cachedDotEnv) return cachedDotEnv;
  const result: Record<string, string> = {};
  const candidates = [
    path.resolve(process.cwd(), ".env.local"),
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "..", ".env"),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || !line.includes("=")) continue;
        const idx = line.indexOf("=");
        const key = line.slice(0, idx).trim();
        const val = line
          .slice(idx + 1)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (key && !(key in result)) {
          result[key] = val;
        }
      }
    } catch {
      // ignore unreadable fallback paths (e.g. serverless read-only env)
    }
  }
  cachedDotEnv = result;
  return result;
}

export function getEnv(name: string, fallback = ""): string {
  const fromProcess = process.env[name];
  if (fromProcess && fromProcess.trim()) return fromProcess.trim();
  if (process.env.NODE_ENV === "production") return fallback;
  const fromFile = readFallbackEnv()[name];
  if (fromFile && fromFile.trim()) return fromFile.trim();
  return fallback;
}

export function getAxiomsConfig() {
  return {
    apiKey: getEnv("AXIOMS_API_KEY"),
    axiomsUrl: getEnv("AXIOMS_MCP_URL", "https://mcp.axioms.ai/mcp"),
    dealsUrl: getEnv("SIMPLYCODES_MCP_URL", "https://mcp.axioms.ai/mcp/deals"),
    geminiApiKey: getEnv("GEMINI_API_KEY"),
  };
}
