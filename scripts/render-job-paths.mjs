import fs from "node:fs";
import path from "node:path";

function isRealDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    return !stat.isSymbolicLink() && stat.isDirectory() && fs.realpathSync(directory) === directory;
  } catch {
    return false;
  }
}

export function realJobDirectory(directory) {
  const expected = path.resolve(directory);
  const projectDirectory = path.dirname(expected);
  const jobsRoot = path.dirname(projectDirectory);
  return [jobsRoot, projectDirectory, expected].every(isRealDirectory) ? expected : null;
}

export function jobArtifactPath(directory, relativePath, leafKind = "file") {
  const root = realJobDirectory(directory);
  if (!root || typeof relativePath !== "string" || path.isAbsolute(relativePath)) return null;
  const segments = relativePath.split(/[\\/]/);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;

  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    const isLeaf = index === segments.length - 1;
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      return error?.code === "ENOENT" && isLeaf ? current : null;
    }
    if (stat.isSymbolicLink() || fs.realpathSync(current) !== current) return null;
    if (!isLeaf && !stat.isDirectory()) return null;
    if (isLeaf && !(leafKind === "directory" ? stat.isDirectory() : stat.isFile())) return null;
  }
  return current;
}

export function removeJobArtifact(directory, relativePath, recursive = false) {
  const artifact = jobArtifactPath(directory, relativePath, recursive ? "directory" : "file");
  if (!artifact || !fs.existsSync(artifact)) return false;
  fs.rmSync(artifact, { force: true, recursive });
  return true;
}

export function removeJobDirectory(directory) {
  const realDirectory = realJobDirectory(directory);
  if (!realDirectory) return false;
  fs.rmSync(realDirectory, { force: true, recursive: true });
  return true;
}
