export interface ParsedWslLocation {
  wslPath: string;
  distro?: string;
}

export function parseWslLocation(rawInput: string): ParsedWslLocation | null {
  if (!rawInput || typeof rawInput !== "string") return null;
  let value = rawInput.trim();
  if (!value) return null;

  if (value.startsWith("file://")) {
    try {
      const url = new URL(value);
      const host = decodeURIComponent(url.hostname).toLowerCase();
      const pathname = decodeURIComponent(url.pathname);
      if (host === "wsl.localhost" || host === "wsl$") {
        const parts = pathname.replace(/^\/+/, "").split("/");
        const distro = parts.shift();
        if (!distro) return null;
        return { distro, wslPath: "/" + parts.join("/") };
      }
      if (!host) {
        value = pathname.replace(/^\/([a-zA-Z]:\/)/, "$1");
      }
    } catch {
      return null;
    }
  }

  const unc = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(value);
  if (unc) {
    const distro = unc[1];
    const rest = (unc[2] ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return { distro, wslPath: rest ? `/${rest}` : "/" };
  }

  const drive = /^([a-zA-Z]):[\\/](.*)$/.exec(value);
  if (drive) {
    const letter = drive[1].toLowerCase();
    const rest = drive[2].replace(/\\/g, "/").replace(/\/+$/, "");
    return { wslPath: rest ? `/mnt/${letter}/${rest}` : `/mnt/${letter}` };
  }

  if (value.startsWith("/")) {
    const normalized = value.replace(/\/+$/, "") || "/";
    return { wslPath: normalized };
  }

  return null;
}

export function toWslPath(rawInput: string): string {
  const parsed = parseWslLocation(rawInput);
  if (!parsed) throw new Error(`Cannot resolve workspace path for WSL: ${rawInput}`);
  return parsed.wslPath;
}
