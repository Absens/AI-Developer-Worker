export interface VisualQaSettings {
  visualQaDir?: string;
  visualQaPath?: string;
  qaScenariosEnabled?: boolean;
}

export function validVisualQaSettings({ visualQaDir: dir, visualQaPath: path, qaScenariosEnabled }: VisualQaSettings): boolean {
  if (!dir) return !path && !qaScenariosEnabled;
  const validPart = (part: string) => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part);
  return dir.length <= 256 && dir.split("/").every(validPart) &&
    (!path || path === "/" || (path.length <= 256 && path.startsWith("/") &&
      path.slice(1).replace(/\/$/, "").split("/").every(validPart)));
}
