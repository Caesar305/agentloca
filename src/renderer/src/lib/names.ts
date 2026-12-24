const NAMES = [
  'Chispa', 'Rayo', 'Bruja', 'Mango', 'Fuego', 'Coquí', 'Turbo', 'Croqueta', 'Gallo', 'Tiburón',
  'Cafecito', 'Trueno', 'Pantera', 'Maraca', 'Cohete', 'Iguana', 'Salsa', 'Pirata', 'Volcán', 'Loca'
]

/** A name nobody on the team has yet. */
export function freshName(taken: string[]): string {
  const used = new Set(taken)
  const free = NAMES.filter((n) => !used.has(n))
  if (free.length) return free[Math.floor(Math.random() * free.length)]
  for (let i = 2; ; i++) if (!used.has(`Loca ${i}`)) return `Loca ${i}`
}
