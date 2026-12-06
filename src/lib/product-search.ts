import type { Product } from './types'

/**
 * Escapes LIKE/ILIKE wildcards so a typed term is matched literally.
 * Shared by the bill form and the DC form product searches.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

/**
 * Whether the typed term is already an exact (case-insensitive) match of one of
 * the suggested products, by name or product code. When it is, quick-create is
 * hidden: the item is already in the catalog.
 */
export function isExactProductMatch(term: string, matches: Product[]): boolean {
  const t = term.trim().toLowerCase()
  return matches.some(p => p.name.toLowerCase() === t || (p.product_code?.toLowerCase() ?? '') === t)
}
