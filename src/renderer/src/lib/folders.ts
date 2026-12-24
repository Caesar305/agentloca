export const folderName = (cwd: string): string => cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd

export const sameFolder = (a: string, b: string): boolean => {
  const n = (s: string): string => s.replace(/[\\/]+$/, '').replaceAll('/', '\\').toLowerCase()
  return n(a) === n(b)
}
